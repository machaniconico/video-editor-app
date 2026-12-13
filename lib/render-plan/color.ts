import type { RGBA } from "./types";

const NAMED_COLORS = new Map([
  ["white", "ffffff"],
  ["black", "000000"],
  ["red", "ff0000"],
  ["green", "008000"],
  ["blue", "0000ff"],
  ["yellow", "ffff00"],
  ["cyan", "00ffff"],
  ["magenta", "ff00ff"],
  ["orange", "ffa500"],
  ["gray", "808080"],
  ["grey", "808080"],
  ["transparent", "00000000"],
]);

const CSS_NUMBER = /^[+-]?(?:\d+\.?\d*|\.\d+)%?$/;

function parseComponent(value: string, max: number): number | null {
  if (!CSS_NUMBER.test(value)) return null;
  const percentage = value.endsWith("%");
  const number = Number(percentage ? value.slice(0, -1) : value);
  if (!Number.isFinite(number)) return null;
  return Math.max(0, Math.min(1, number / (percentage ? 100 : max)));
}

export function parseColor(color: string): RGBA | null {
  const value = color.trim().toLowerCase();
  const hexMatch = /^#([0-9a-f]{3,4}|[0-9a-f]{6}|[0-9a-f]{8})$/.exec(value);
  let hex = hexMatch?.[1] ?? NAMED_COLORS.get(value);
  if (hex) {
    if (hex.length <= 4) hex = [...hex].map((digit) => digit + digit).join("");
    return [
      parseInt(hex.slice(0, 2), 16) / 255,
      parseInt(hex.slice(2, 4), 16) / 255,
      parseInt(hex.slice(4, 6), 16) / 255,
      hex.length === 8 ? parseInt(hex.slice(6, 8), 16) / 255 : 1,
    ];
  }

  const functional = /^rgba?\(([^()]*)\)$/.exec(value);
  if (!functional) return null;
  const parts = functional[1].split("/");
  if (parts.length > 2) return null;
  const body = parts[0].trim();
  const commaSeparated = body.includes(",");
  const channels = commaSeparated ? body.split(",").map((channel) => channel.trim()) : body.split(/\s+/);
  const alphaValue = commaSeparated && channels.length === 4 && parts.length === 1
    ? channels.pop()
    : parts[1]?.trim();
  if (channels.length !== 3) return null;
  const [red, green, blue] = channels.slice(0, 3).map((channel) => parseComponent(channel, 255));
  const alpha = alphaValue === undefined ? 1 : parseComponent(alphaValue, 1);
  if (red === null || green === null || blue === null || alpha === null) return null;
  return [red, green, blue, alpha];
}
