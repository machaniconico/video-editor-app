import { sha256 } from "@noble/hashes/sha2";
import { bytesToHex } from "@noble/hashes/utils";
import type { ColorAdjustments } from "../editor-context";
import { sampleCubeLut } from "./cube-lut";
import type { ParsedCubeLut } from "./cube-lut";
import { applyColorWheels, applyHslAdjustments } from "./hsl-color";
import type { ColorWheelAdjustments, HslAdjustments } from "./hsl-color";
import { luminance, mix, presetLooks } from "./looks";
import { createToneCurveTransform } from "./tone-curves";
import type { ToneCurveAdjustments } from "./tone-curves";

const LUT_SIZE = 33;
const LAST_GRID_INDEX = LUT_SIZE - 1;
const BASE64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

type RGB = readonly [number, number, number];
type Transform = (rgb: RGB) => RGB;
type ColorParameters = Partial<Omit<ColorAdjustments, "sharpness" | "vignetteAmount" | "hsl" | "colorWheels" | "toneCurves">>;

export type LutEffect = { enabled?: boolean } & (
  | { type: "preset"; presetId: string; intensity: number }
  | { type: "color"; params: ColorParameters }
  | { type: "hsl"; hsl: HslAdjustments }
  | { type: "wheels"; wheels: ColorWheelAdjustments }
  | { type: "curves"; curves: ToneCurveAdjustments }
  | { type: "cube"; lut: ParsedCubeLut; intensity: number }
);

export interface BakedLut {
  lutId: string;
  size: 33;
  format: "u8rgb";
  data: string;
}

function unit(value: number): number {
  return Math.max(0, Math.min(1, value));
}

function slider(value = 0, min = -1): number {
  return Number.isFinite(value) ? Math.max(min, Math.min(1, value / 100)) : 0;
}

function colorTransform(params: ColorParameters): Transform {
  const brightness = slider(params.brightness) / 2;
  const contrast = 1 + slider(params.contrast);
  const exposure = 2 ** slider(params.exposure);
  const temperature = slider(params.temperature) / 8;
  const highlights = slider(params.highlights) / 2;
  const shadows = slider(params.shadows) / 2;
  const saturation = 1 + slider(params.saturation);
  const fade = slider(params.fade, 0) / 4;

  return (rgb) => {
    const light = luminance(rgb);
    const tonal = highlights * light ** 2 + shadows * (1 - light) ** 2;
    const tone = (value: number) => (value * exposure + brightness - 0.5) * contrast + 0.5 + tonal;
    const r = tone(rgb[0]) + temperature;
    const g = tone(rgb[1]);
    const b = tone(rgb[2]) - temperature;
    const gray = luminance([r, g, b]);
    return [
      unit(mix(mix(gray, r, saturation), 0.5, fade)),
      unit(mix(mix(gray, g, saturation), 0.5, fade)),
      unit(mix(mix(gray, b, saturation), 0.5, fade)),
    ];
  };
}

function makeTransform(effect: LutEffect): Transform {
  if (effect.type === "color") return colorTransform(effect.params);
  if (effect.type === "hsl") return (rgb) => applyHslAdjustments(rgb, effect.hsl);
  if (effect.type === "wheels") return (rgb) => applyColorWheels(rgb, effect.wheels);
  if (effect.type === "curves") return createToneCurveTransform(effect.curves);
  const intensity = slider(effect.intensity, 0);
  if (effect.type === "cube") {
    const { lut } = effect;
    return (rgb) => {
      const [r, g, b] = sampleCubeLut(lut, rgb);
      return [mix(rgb[0], r, intensity), mix(rgb[1], g, intensity), mix(rgb[2], b, intensity)];
    };
  }
  const look = presetLooks.get(effect.presetId);
  if (!look) throw new RangeError(`Unsupported color preset: ${effect.presetId}`);
  return (rgb) => {
    const [r, g, b] = look(rgb);
    return [mix(rgb[0], r, intensity), mix(rgb[1], g, intensity), mix(rgb[2], b, intensity)];
  };
}

// There are three bytes per grid point, so the complete table needs no padding.
function encodeRgb(bytes: Uint8Array): string {
  let encoded = "";
  for (let i = 0; i < bytes.length; i += 3) {
    const triplet = (bytes[i] << 16) | (bytes[i + 1] << 8) | bytes[i + 2];
    encoded += BASE64[triplet >> 18] + BASE64[(triplet >> 12) & 63] +
      BASE64[(triplet >> 6) & 63] + BASE64[triplet & 63];
  }
  return encoded;
}

/** Bake color-only effects in stack order in gamma-encoded Rec.709/sRGB. */
export function bakeLut(effects: readonly LutEffect[]): BakedLut {
  const transforms = effects.filter((effect) => effect.enabled !== false).map(makeTransform);
  const bytes = new Uint8Array(LUT_SIZE ** 3 * 3);

  let index = 0;
  // R is the fastest axis, followed by G and then B.
  for (let b = 0; b < LUT_SIZE; b++) {
    for (let g = 0; g < LUT_SIZE; g++) {
      for (let r = 0; r < LUT_SIZE; r++) {
        let rgb: RGB = [r / LAST_GRID_INDEX, g / LAST_GRID_INDEX, b / LAST_GRID_INDEX];
        for (const transform of transforms) rgb = transform(rgb);
        bytes[index++] = Math.round(rgb[0] * 255);
        bytes[index++] = Math.round(rgb[1] * 255);
        bytes[index++] = Math.round(rgb[2] * 255);
      }
    }
  }

  return {
    lutId: bytesToHex(sha256(bytes)),
    size: LUT_SIZE,
    format: "u8rgb",
    data: encodeRgb(bytes),
  };
}
