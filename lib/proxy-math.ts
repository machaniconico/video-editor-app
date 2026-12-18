export const PROXY_MATH_VERSION = 1,
  PROXY_MIN_EDGE = 16,
  PROXY_MAX_SOURCE_EDGE = 16384,
  PROXY_MAX_LONG_EDGE = 1920,
  PROXY_AUDIO_BITRATE = 128000,
  PROXY_KEYFRAME_INTERVAL_SEC = 1;
export interface ProxySize {
  width: number;
  height: number;
}
const edge = (n: number) =>
  Number.isInteger(n) && n >= PROXY_MIN_EDGE && n <= PROXY_MAX_SOURCE_EDGE;
export function orientedSize(
  w: number,
  h: number,
  r: number,
): ProxySize | null {
  if (!edge(w) || !edge(h) || !Number.isInteger(r) || r % 90 !== 0) return null;
  return r % 180 === 0 ? { width: w, height: h } : { width: h, height: w };
}
export function computeProxyDimensions(
  w: number,
  h: number,
  m: number,
): ProxySize | null {
  if (!edge(w) || !edge(h) || (m !== 480 && m !== 720)) return null;
  const s = Math.min(w, h),
    l = Math.max(w, h),
    c = PROXY_MAX_LONG_EDGE;
  let short = s - (s % 2),
    long = l - (l % 2);
  if (s > m || l > c) {
    if (c * s < m * l) {
      long = c;
      short = 2 * Math.floor((s * c + l) / (2 * l));
    } else {
      short = m;
      long = 2 * Math.floor((l * m + s) / (2 * s));
    }
  }
  return short < PROXY_MIN_EDGE
    ? null
    : w >= h
      ? { width: long, height: short }
      : { width: short, height: long };
}
export function computeProxyBitrate(m: number, q: string) {
  if (q !== "fast" && q !== "balanced") return null;
  return m === 480
    ? q === "fast"
      ? 1000000
      : 1800000
    : m === 720
      ? q === "fast"
        ? 2000000
        : 3500000
      : null;
}
function path(uri: string) {
  return uri
    .split(/[?#]/, 1)[0]
    .replace(/[A-Z]/g, (c) => c.toLowerCase())
    .replace(/\/+/g, "/");
}
function valid(uri: string) {
  return (
    typeof uri === "string" &&
    uri.length > 0 &&
    uri.length <= 4096 &&
    !/[\x00-\x1f\x7f\\]|^ | $/.test(uri) &&
    !/\.\.|%2e|%00|%5c/.test(path(uri))
  );
}
export function validProxySource(uri: string) {
  return (
    valid(uri) &&
    ((uri.startsWith("file:///") && uri.length >= 9) ||
      (uri.startsWith("content://") && uri.length >= 11))
  );
}
export function validateProxyParams(
  s: string,
  o: string,
  m: number,
  q: string,
) {
  if (m !== 480 && m !== 720) return "max-resolution";
  if (q !== "fast" && q !== "balanced") return "quality";
  if (!validProxySource(s)) return "source-uri";
  if (
    !valid(o) ||
    !o.startsWith("file:///") ||
    /[?#]/.test(o) ||
    !/^proxy_[a-z0-9_]{1,80}\.mp4$/.test(o.slice(o.lastIndexOf("/") + 1))
  )
    return "output-uri";
  return path(s) === path(o) ? "same-path" : null;
}
