type RGB = readonly [number, number, number];
type Look = (rgb: RGB) => RGB;

export function luminance([r, g, b]: RGB): number {
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

export function mix(from: number, to: number, amount: number): number {
  return from + (to - from) * amount;
}

function tint([r, g, b]: RGB, [red, green, blue]: RGB, opacity: number): RGB {
  return [mix(r, red, opacity), mix(g, green, opacity), mix(b, blue, opacity)];
}

// The tint strengths match the editor's preset overlays. Monochrome uses
// Rec.709 luma so it removes all chroma at full intensity.
export const presetLooks: ReadonlyMap<string, Look> = new Map<string, Look>([
  ["original", (rgb) => rgb],
  ["vivid", (rgb) => tint(rgb, [1, 100 / 255, 100 / 255], 0.15)],
  ["mono", (rgb) => {
    const gray = luminance(rgb);
    return [gray, gray, gray];
  }],
  ["sepia", (rgb) => tint(rgb, [180 / 255, 140 / 255, 80 / 255], 0.3)],
  ["warm", (rgb) => tint(rgb, [1, 180 / 255, 50 / 255], 0.2)],
  ["cool", (rgb) => tint(rgb, [50 / 255, 100 / 255, 1], 0.2)],
  ["dramatic", (rgb) => tint(rgb, [0, 0, 0], 0.3)],
  ["fade", (rgb) => tint(rgb, [1, 1, 1], 0.25)],
]);
