import type { ExportSettings } from "../export-service";

const QUALITY_MAP = {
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

export function resolveOutputSize(aspectRatio: string | undefined, quality: ExportSettings["quality"]) {
  const preset = Object.prototype.hasOwnProperty.call(QUALITY_MAP, quality) ? QUALITY_MAP[quality] : QUALITY_MAP.medium;
  const ratio = ASPECT_RATIOS.get(aspectRatio ?? "16:9") ?? 16 / 9;

  if (ratio < 1) {
    const height = Math.min(1920, preset.height / ratio);
    return { ...preset, width: roundEven(height * ratio), height: roundEven(height) };
  }
  if (ratio <= 16 / 9) {
    return { ...preset, width: roundEven(preset.height * ratio), height: preset.height };
  }
  return { ...preset, height: roundEven(preset.width / ratio) };
}
