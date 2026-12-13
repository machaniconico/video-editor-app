export type ChromaKeySettings = {
  enabled: boolean;
  keyColor: string;
  similarity: number;
  smoothness: number;
  spillSuppression: number;
};

export const DEFAULT_CHROMA_KEY: ChromaKeySettings = {
  enabled: false,
  keyColor: "#00FF00",
  similarity: 35,
  smoothness: 15,
  spillSuppression: 50,
};

export const CHROMA_KEY_COLOR_PRESETS = [
  { label: "グリーン", color: "#00FF00" },
  { label: "ブルー", color: "#0047FF" },
  { label: "マゼンタ", color: "#FF00FF" },
  { label: "ホワイト", color: "#FFFFFF" },
] as const;

type Rgb = [r: number, g: number, b: number];
type YCbCr = [y: number, cb: number, cr: number];
type ChromaKeyInput = Partial<ChromaKeySettings> & { color?: string };

const clamp = (value: number, max: number) => Math.min(max, Math.max(0, value));
const isHexRgb = (value: unknown): value is string =>
  typeof value === "string" && value.length === 7 && /^#[\da-f]{6}$/i.test(value);

/** Invalid input falls back to the default screen color. */
export function parseHexRgb(hex: string): Rgb {
  const rgb = Number.parseInt((isHexRgb(hex) ? hex : DEFAULT_CHROMA_KEY.keyColor).slice(1), 16);
  return [rgb >> 16, (rgb >> 8) & 255, rgb & 255];
}

/** Full-range BT.601 from byte RGB to normalized Y, Cb and Cr. */
export function rgbToYCbCr(r: number, g: number, b: number): YCbCr {
  const y = (g + 0.299 * (r - g) + 0.114 * (b - g)) / 255;
  return [y, (b / 255 - y) / 1.772, (r / 255 - y) / 1.402];
}

function sanitizePercent(value: number | undefined, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) ? clamp(value, 100) : fallback;
}

export function sanitizeChromaKey(input?: ChromaKeyInput | null): ChromaKeySettings | undefined {
  if (input?.enabled !== true) return undefined;
  // Existing projects stored the same value under `color`.
  const keyColor = isHexRgb(input.keyColor)
    ? input.keyColor
    : input.color ?? input.keyColor ?? DEFAULT_CHROMA_KEY.keyColor;
  if (!isHexRgb(keyColor)) return undefined;
  return {
    enabled: true,
    keyColor: keyColor.toUpperCase(),
    similarity: sanitizePercent(input.similarity, DEFAULT_CHROMA_KEY.similarity),
    smoothness: sanitizePercent(input.smoothness, DEFAULT_CHROMA_KEY.smoothness),
    spillSuppression: sanitizePercent(input.spillSuppression, DEFAULT_CHROMA_KEY.spillSuppression),
  };
}

const LUMA_FADE_START = 0.15;
const LUMA_FADE_END = 0.35;
const MAX_LUMA_GAIN = 2.5;

function prepareKey(settings: ChromaKeySettings) {
  const rgb = parseHexRgb(settings.keyColor);
  const [y, cb, cr] = rgbToYCbCr(...rgb);
  const chroma = Math.hypot(cb, cr);
  // Treat one-byte RGB channel differences as neutral and fade into hue keying.
  const neutralChroma = 1 / 255;
  const chromaticChroma = 0.08;
  const achromaticWeight = clamp((chromaticChroma - chroma) / (chromaticChroma - neutralChroma), 1);
  // Luma stays active until the key is chromatic enough that hue alone separates it.
  const lumaWeight = clamp((LUMA_FADE_END - chroma) / (LUMA_FADE_END - LUMA_FADE_START), 1);
  // Hue-only keys (e.g. blue, chroma ~0.47) must still put neutrals past the feather end.
  const neutralGain = 1 + (Math.max(0.5 / Math.max(chroma, 1e-6), 1) - 1) * (1 - lumaWeight);
  return {
    y, cb, cr, achromaticWeight, lumaWeight,
    // Saturated foreground colors should stay opaque against a neutral screen.
    chromaScale: (1 + 1.5 * achromaticWeight) * neutralGain,
    similarity: settings.similarity,
    smoothness: settings.smoothness,
    spill: settings.spillSuppression / 100 * (1 - achromaticWeight),
    chroma,
    redOffset: rgb[0] - y * 255,
    greenOffset: rgb[1] - y * 255,
    blueOffset: rgb[2] - y * 255,
  };
}

type PreparedKey = ReturnType<typeof prepareKey>;

/**
 * Neutral keys compare luma as-is. Low-chroma keys stretch each side of the key
 * luma to the full 0..1 range so black and white stay opaque against beige or gray-green.
 */
function lumaDistance(y: number, key: PreparedKey): number {
  const delta = y - key.y;
  const side = Math.max(delta < 0 ? key.y : 1 - key.y, 0.05);
  const gain = Math.min(MAX_LUMA_GAIN,
    key.achromaticWeight + (1 - key.achromaticWeight) / side);
  return delta * gain * key.lumaWeight;
}

function matteAlpha([y, cb, cr]: YCbCr, key: PreparedKey): number {
  const distance = clamp(Math.hypot(
    (cb - key.cb) * key.chromaScale,
    (cr - key.cr) * key.chromaScale,
    lumaDistance(y, key),
  ), 1) * 100;
  if (distance <= key.similarity) return 0;
  if (key.smoothness === 0) return 1;
  const t = clamp((distance - key.similarity) / key.smoothness, 1);
  return t * t * (3 - 2 * t);
}

export function computeChromaAlpha(r: number, g: number, b: number, settings: ChromaKeySettings): number {
  const clean = sanitizeChromaKey(settings);
  return clean ? matteAlpha(rgbToYCbCr(r, g, b), prepareKey(clean)) : 1;
}

function channelLimit(channel: number, offset: number): number {
  if (offset > 0) return channel / offset;
  if (offset < 0) return (255 - channel) / -offset;
  return Infinity;
}

function despill(r: number, g: number, b: number, [, cb, cr]: YCbCr, key: PreparedKey): Rgb {
  if (key.spill === 0) return [r, g, b];
  // Attenuate the key hue, tapering to zero for increasingly different hues.
  const along = cb * key.cb + cr * key.cr;
  const across = Math.abs(cb * key.cr - cr * key.cb);
  const amount = Math.max(0, along - across) / (key.chroma * key.chroma) * key.spill;
  // Removing luma-free RGB offsets preserves brightness. Limit the correction
  // before it reaches a channel bound so per-channel clipping cannot alter luma.
  const scale = Math.min(amount,
    channelLimit(r, key.redOffset), channelLimit(g, key.greenOffset), channelLimit(b, key.blueOffset));
  return [
    clamp(r - scale * key.redOffset, 255),
    clamp(g - scale * key.greenOffset, 255),
    clamp(b - scale * key.blueOffset, 255),
  ];
}

export function suppressColorSpill(r: number, g: number, b: number, settings: ChromaKeySettings): Rgb {
  const clean = sanitizeChromaKey(settings);
  return clean ? despill(r, g, b, rgbToYCbCr(r, g, b), prepareKey(clean)) : [r, g, b];
}

export function applyChromaKeyRgba(rgba: Uint8ClampedArray, settings: ChromaKeySettings): Uint8ClampedArray {
  const output = new Uint8ClampedArray(rgba);
  if (rgba.length === 0 || rgba.length % 4 !== 0) return output;
  const clean = sanitizeChromaKey(settings);
  if (!clean) return output;
  const key = prepareKey(clean);

  for (let i = 0; i < rgba.length; i += 4) {
    if (rgba[i + 3] === 0) continue;
    const r = rgba[i];
    const g = rgba[i + 1];
    const b = rgba[i + 2];
    const pixel = rgbToYCbCr(r, g, b);
    output[i + 3] = rgba[i + 3] * matteAlpha(pixel, key);
    if (output[i + 3] > 0 && key.spill > 0) {
      const [red, green, blue] = despill(r, g, b, pixel, key);
      output[i] = red;
      output[i + 1] = green;
      output[i + 2] = blue;
    }
  }
  return output;
}
