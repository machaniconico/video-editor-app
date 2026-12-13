import type { ExportSettings } from "../export-service";

const QUALITY_MAP = {
  uhd: { width: 3840, height: 2160, videoBitrate: 32_000_000, audioBitrate: 192_000 },
  high: { width: 1920, height: 1080, videoBitrate: 8_000_000, audioBitrate: 192_000 },
  medium: { width: 1280, height: 720, videoBitrate: 4_000_000, audioBitrate: 128_000 },
  low: { width: 854, height: 480, videoBitrate: 2_000_000, audioBitrate: 96_000 },
} satisfies Record<ExportSettings["quality"], Record<string, number>>;

// Keep these ratios in sync with the editor presets without importing the editor at runtime.
const ASPECT_RATIOS = new Map([
  ["9:16", 9 / 16],
  ["16:9", 16 / 9],
  ["1:1", 1],
  ["4:5", 4 / 5],
  ["4:3", 4 / 3],
  ["21:9", 21 / 9],
]);

function roundEven(value: number): number {
  return 2 * Math.round(value / 2);
}

function resolveRatio(aspectRatio: string | undefined): number {
  return ASPECT_RATIOS.get(aspectRatio ?? "16:9") ?? 16 / 9;
}

export type CustomSizeIssue = "empty" | "notDigits" | "odd" | "tooSmall" | "tooLarge";
export type CustomSize =
  | { issue: null; width: number; height: number }
  | { issue: CustomSizeIssue };

/** Custom output size for a width, keeping the project ratio. The limit is the 4K UHD size of that ratio. */
export function resolveCustomSize(aspectRatio: string | undefined, width: number): CustomSize {
  const max = resolveOutputSize(aspectRatio, "uhd");
  if (width > max.width) return { issue: "tooLarge" };
  if (!Number.isInteger(width)) return { issue: "notDigits" };
  if (width < 2) return { issue: "tooSmall" };
  if (width % 2 !== 0) return { issue: "odd" };
  const height = roundEven(width / resolveRatio(aspectRatio));
  if (height < 2) return { issue: "tooSmall" };
  if (height > max.height) return { issue: "tooLarge" };
  return { issue: null, width, height };
}

/** Same as `resolveCustomSize` for typed text, which must be ASCII decimal digits only. */
export function resolveCustomSizeInput(aspectRatio: string | undefined, text: string): CustomSize {
  if (text === "") return { issue: "empty" };
  if (!/^[0-9]+$/.test(text)) return { issue: "notDigits" };
  return resolveCustomSize(aspectRatio, Number(text));
}

/**
 * Bitrates always come from `quality`. `customWidth` replaces only the dimensions, and an invalid one
 * throws instead of falling back to the preset size.
 */
export function resolveOutputSize(
  aspectRatio: string | undefined,
  quality: ExportSettings["quality"],
  customWidth?: number,
): { width: number; height: number; videoBitrate: number; audioBitrate: number } {
  const preset = Object.prototype.hasOwnProperty.call(QUALITY_MAP, quality) ? QUALITY_MAP[quality] : QUALITY_MAP.medium;
  const ratio = resolveRatio(aspectRatio);

  if (customWidth !== undefined) {
    const custom = resolveCustomSize(aspectRatio, customWidth);
    if (custom.issue !== null) throw new RangeError(`Invalid custom width: ${custom.issue}`);
    return { ...preset, width: custom.width, height: custom.height };
  }
  if (ratio < 1) {
    // Only UHD raises the portrait cap; the other presets keep their previous output sizes.
    const maxHeight = preset === QUALITY_MAP.uhd ? 3840 : 1920;
    const height = Math.min(maxHeight, preset.height / ratio);
    return { ...preset, width: roundEven(height * ratio), height: roundEven(height) };
  }
  if (ratio <= 16 / 9) {
    return { ...preset, width: roundEven(preset.height * ratio), height: preset.height };
  }
  return { ...preset, height: roundEven(preset.width / ratio) };
}
