import type { OpacityKey, Sec } from "./types";

export function normalizeOpacityKeys(raw: unknown, clipOffset: Sec): OpacityKey[] {
  if (!Array.isArray(raw)) return [];
  const byTime = new Map<number, OpacityKey>();
  for (const entry of raw) {
    if (entry === null || typeof entry !== "object" || Array.isArray(entry)) continue;
    const { property, time, value, easing } = entry;
    if (property !== "opacity" || !Number.isFinite(time) || !Number.isFinite(value)) continue;
    const t = clipOffset + time;
    if (!(t >= 0 && t <= 86_400)) continue;
    const v = Math.max(0, Math.min(value, 100)) / 100;
    const ease = easing === "ease-in" || easing === "ease-out" || easing === "ease-in-out" ? easing : "linear";
    byTime.set(t, { prop: "opacity", t: t || 0, v, ease });
  }
  const keys = [...byTime.values()].sort((a, b) => a.t - b.t);
  return keys.some((key) => key.v !== 1) ? keys : [];
}

export function opacityAt(keys: readonly OpacityKey[], t: Sec): number {
  if (!Number.isFinite(t)) throw new RangeError("Opacity time must be finite");
  if (keys.length === 0) return 1;
  if (t <= keys[0].t) return keys[0].v;
  const right = keys.findIndex((key) => t < key.t);
  if (right === -1) return keys[keys.length - 1].v;
  const a = keys[right - 1];
  const b = keys[right];
  if (t === a.t) return a.v;
  const u = (t - a.t) / (b.t - a.t);
  let e = u;
  switch (b.ease) {
    case "ease-in": e = u * u; break;
    case "ease-out": e = u * (2 - u); break;
    case "ease-in-out": e = u < 0.5 ? 2 * u * u : -1 + (4 - 2 * u) * u; break;
  }
  return a.v + (b.v - a.v) * e;
}
