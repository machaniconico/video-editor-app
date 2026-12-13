import { isIP } from "node:net";

export function parseTrustProxy(value?: string): number | false {
  const configured = value?.trim().toLowerCase();
  if (!configured) return 1;
  if (!/^\d+$/u.test(configured)) return false;
  const hops = Number(configured);
  return Number.isSafeInteger(hops) && hops > 0 ? hops : false;
}

type RateLimitOptions = {
  maxRequests: number;
  windowMs: number;
  maxEntries?: number;
  now?: () => number;
};

type RateLimitResult =
  | { allowed: true; remaining: number; resetAtMs: number }
  | { allowed: false; retryAfterSec: number; resetAtMs: number };

export function createIpRateLimiter({
  maxRequests,
  windowMs,
  maxEntries = 10_000,
  now = () => performance.timeOrigin + performance.now(),
}: RateLimitOptions) {
  if (![maxRequests, windowMs, maxEntries].every((value) => Number.isSafeInteger(value) && value > 0)) {
    throw new RangeError("Rate limit options must be positive safe integers");
  }

  const entries = new Map<string, { count: number; resetAtMs: number }>();
  let lastNow = -Infinity;

  return (ip: string): RateLimitResult => {
    const currentTime = Math.max(lastNow, now());
    lastNow = currentTime;
    let entry = entries.get(ip);

    if (!entry || entry.resetAtMs <= currentTime) {
      // Fixed windows and a nondecreasing clock keep insertion order in expiry order.
      for (const [key, oldest] of entries) {
        if (oldest.resetAtMs > currentTime) break;
        entries.delete(key);
      }
      if (entries.size >= maxEntries) {
        const oldest = entries.keys().next();
        if (!oldest.done) entries.delete(oldest.value);
      }
      entry = { count: 0, resetAtMs: currentTime + windowMs };
      entries.set(ip, entry);
    }

    const { resetAtMs } = entry;
    if (entry.count >= maxRequests) {
      return { allowed: false, retryAfterSec: Math.ceil((resetAtMs - currentTime) / 1000), resetAtMs };
    }
    entry.count++;
    return { allowed: true, remaining: maxRequests - entry.count, resetAtMs };
  };
}

type ClientIpRequest = {
  ip?: string;
  socket?: { remoteAddress?: string };
  headers?: { [name: string]: string | string[] | undefined };
};

function normalizeIp(raw: string | undefined): string | undefined {
  const ip = raw?.trim();
  if (!ip || ip.length > 64) return;
  const family = isIP(ip);
  if (family === 4) return ip;
  if (family !== 6) return;

  const address = ip.split("%", 1)[0];
  const canonical = new URL(`http://[${address}]`).hostname.slice(1, -1);
  const mapped = /^::ffff:([\da-f]{1,4}):([\da-f]{1,4})$/u.exec(canonical);
  if (!mapped) return canonical;

  const high = Number.parseInt(mapped[1], 16);
  const low = Number.parseInt(mapped[2], 16);
  return [high >> 8, high & 255, low >> 8, low & 255].join(".");
}

export function extractClientIp(req: ClientIpRequest): string {
  const directIp = normalizeIp(req.ip) ?? normalizeIp(req.socket?.remoteAddress);
  // A forwarded header is only a fallback when Express and the socket supply no address.
  if (directIp || req.ip !== undefined) return directIp ?? "unknown";

  const forwarded = req.headers?.["x-forwarded-for"];
  for (const header of typeof forwarded === "string" ? [forwarded] : forwarded ?? []) {
    for (const value of header.split(",")) {
      const ip = normalizeIp(value);
      if (ip) return ip;
    }
  }
  return "unknown";
}
