import dns from "node:dns/promises";
import { EventEmitter } from "node:events";
import http, { type ClientRequest, type IncomingMessage } from "node:http";
import { Readable } from "node:stream";
import { URL } from "node:url";
import { TRPCClientError } from "@trpc/client";
import express from "express";
import { afterEach, describe, expect, it, vi } from "vitest";
import { encodePcm16Wav } from "../lib/audio-wav";
import { transcribeProjectToCaptions } from "../lib/whisper-captions";
import type { TrpcContext } from "../server/_core/context";
import { getSessionCookieOptions } from "../server/_core/cookies";
import { ENV } from "../server/_core/env";
import { createIpRateLimiter, extractClientIp, parseTrustProxy } from "../server/_core/rateLimit";
import { isSafePublicAudioUrl, resolveSafePublicAudioAddress, transcribeAudio } from "../server/_core/voiceTranscription";
import { appRouter } from "../server/routers";
import type { CaptionTranscriptionResponse } from "../shared/caption-transcription";
import { project } from "./fixtures/interchange";

const originalConfig = { forgeApiUrl: ENV.forgeApiUrl, forgeApiKey: ENV.forgeApiKey };

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  Object.assign(ENV, originalConfig);
});

describe("proxy trust for caption rate limiting", () => {
  it.each([
    [undefined, 1],
    ["", 1],
    ["1", 1],
    [" 2 ", 2],
    ["false", false],
    ["0", false],
    ["true", false],
    ["-1", false],
    ["1.5", false],
    ["9007199254740992", false],
  ])("parses %s as %s", (value, expected) => {
    expect(parseTrustProxy(value)).toBe(expected);
  });

  it.each([[undefined, "192.0.2.2"], ["0", "192.0.2.1"]])(
    "uses the Express client IP for TRUST_PROXY=%s and preserves the cookie domain",
    (value, expected) => {
      const app = express();
      app.set("trust proxy", parseTrustProxy(value));
      const socket = { remoteAddress: "192.0.2.1" };
      const req = Object.assign(Object.create(app.request) as express.Request, {
        socket,
        connection: socket,
        headers: {
          host: "api.service.example:3000",
          "x-forwarded-for": "192.0.2.99, 192.0.2.2",
          "x-forwarded-host": "api.other.example",
          "x-forwarded-proto": "https",
        },
      });

      expect(extractClientIp(req)).toBe(expected);
      expect(getSessionCookieOptions(req)).toMatchObject({ domain: ".service.example", secure: true });
    },
  );
});

describe("caption IP rate limiter", () => {
  it("allows requests up to the limit, rounds retry seconds up and resets at the boundary", () => {
    let now = 100;
    const check = createIpRateLimiter({ maxRequests: 2, windowMs: 3000, now: () => now });

    expect(check("192.0.2.1")).toEqual({ allowed: true, remaining: 1, resetAtMs: 3100 });
    expect(check("192.0.2.1")).toEqual({ allowed: true, remaining: 0, resetAtMs: 3100 });
    now = 1101;
    expect(check("192.0.2.1")).toEqual({ allowed: false, retryAfterSec: 2, resetAtMs: 3100 });
    now = 3099;
    expect(check("192.0.2.1")).toEqual({ allowed: false, retryAfterSec: 1, resetAtMs: 3100 });
    now = 3100;
    expect(check("192.0.2.1")).toEqual({ allowed: true, remaining: 1, resetAtMs: 6100 });
  });

  it("keeps separate allowances for different IPs", () => {
    const check = createIpRateLimiter({ maxRequests: 1, windowMs: 3000 });
    expect(check("192.0.2.1").allowed).toBe(true);
    expect(check("192.0.2.1").allowed).toBe(false);
    expect(check("192.0.2.2").allowed).toBe(true);
  });

  it("removes expired entries before evicting the oldest active entry at capacity", () => {
    let now = 0;
    const check = createIpRateLimiter({ maxRequests: 1, windowMs: 1000, maxEntries: 2, now: () => now });
    check("192.0.2.1");
    now = 500;
    check("192.0.2.2");
    now = 1000;
    check("192.0.2.3");
    expect(check("192.0.2.2").allowed).toBe(false);
    check("192.0.2.4");
    expect(check("192.0.2.3").allowed).toBe(false);
    expect(check("192.0.2.2").allowed).toBe(true);
  });

  it("stays within capacity while processing many distinct keys", () => {
    const check = createIpRateLimiter({ maxRequests: 1, windowMs: 1000, maxEntries: 2, now: () => 0 });
    for (let index = 0; index < 20_000; index++) check(`2001:db8::${index.toString(16)}`);
    expect(check("2001:db8::4e1f").allowed).toBe(false);
    expect(check("2001:db8::4e1d").allowed).toBe(true);
    expect(check("2001:db8::4e1f").allowed).toBe(false);
  });

  it("does not refill the window or increase the retry delay when the clock rolls back", () => {
    let now = 10_000;
    const check = createIpRateLimiter({ maxRequests: 1, windowMs: 2000, now: () => now });
    check("192.0.2.1");
    now = 11_000;
    expect(check("192.0.2.1")).toEqual({ allowed: false, retryAfterSec: 1, resetAtMs: 12_000 });
    now = 500;
    expect(check("192.0.2.1")).toEqual({ allowed: false, retryAfterSec: 1, resetAtMs: 12_000 });
    now = 12_000;
    expect(check("192.0.2.1").allowed).toBe(true);
  });
});

describe("caption client IP extraction", () => {
  it("uses the Express IP ahead of socket and forwarded values", () => {
    expect(extractClientIp({
      ip: " 2001:0DB8:0:0::1 ",
      socket: { remoteAddress: "192.0.2.1" },
      headers: { "x-forwarded-for": "192.0.2.2" },
    })).toBe("2001:db8::1");
  });

  it("prefers a valid socket IP over a forwarded header and normalizes mapped IPv4", () => {
    expect(extractClientIp({
      socket: { remoteAddress: "::ffff:c000:201" },
      headers: { "x-forwarded-for": "192.0.2.2" },
    })).toBe("192.0.2.1");
    expect(extractClientIp({ ip: "::FFFF:192.0.2.1" })).toBe("192.0.2.1");
  });

  it("takes the leftmost valid forwarded address across string or array headers", () => {
    for (const forwarded of ["invalid, 192.0.2.1, 192.0.2.2", ["invalid", "192.0.2.1, 192.0.2.2"]]) {
      expect(extractClientIp({ headers: { "x-forwarded-for": forwarded } })).toBe("192.0.2.1");
    }
  });

  it("rejects invalid, missing and oversized values and ignores forwarded headers when req.ip is set", () => {
    expect(extractClientIp({})).toBe("unknown");
    expect(extractClientIp({ ip: "192.0.2.1:443", headers: { "x-forwarded-for": "192.0.2.2" } })).toBe("unknown");
    expect(extractClientIp({ ip: `fe80::1%${"x".repeat(60)}` })).toBe("unknown");
    expect(extractClientIp({ headers: { "x-forwarded-for": "unknown, [::1], 999.0.0.1" } })).toBe("unknown");
  });
});

describe("caption transcription limit at the router", () => {
  const callerFrom = (ip: string) => appRouter.createCaller({
    user: null,
    req: { ip } as TrpcContext["req"],
    res: {} as TrpcContext["res"],
  });

  it("returns the retry interval before processing audio on the eleventh request", async () => {
    ENV.forgeApiUrl = "https://forge.example";
    ENV.forgeApiKey = "test-key";
    const upload = vi.fn().mockImplementation(async () => Response.json({
      language: "ja", duration: 1, text: "字幕", segments: [{ start: 0, end: 1, text: "字幕" }],
    }));
    vi.stubGlobal("fetch", upload);
    const caller = callerFrom("192.0.2.10");
    for (let attempt = 0; attempt < 10; attempt++) {
      await expect(caller.captions.transcribe({ audioBase64: "AA==" })).resolves.toMatchObject({ ok: true });
    }
    const limited = await caller.captions.transcribe({ audioBase64: "malformed!" });
    expect(limited).toMatchObject({ ok: false, code: "RATE_LIMITED", error: expect.any(String) });
    if (!limited.ok && limited.code === "RATE_LIMITED") {
      expect(limited.retryAfterSec).toBeGreaterThan(0);
      expect(limited.retryAfterSec).toBeLessThanOrEqual(600);
    }
    await expect(caller.captions.transcribe({ audioBase64: "AA==" })).resolves.toMatchObject({ code: "RATE_LIMITED" });
    expect(upload).toHaveBeenCalledTimes(10);
    await expect(callerFrom("192.0.2.11").captions.transcribe({ audioBase64: "AA==" }))
      .resolves.toMatchObject({ ok: true });
  });
});

describe("legacy transcription URL guard", () => {
  it.each([
    "https://cdn.example.com/a.mp3",
    "http://8.8.8.8/a.mp3",
    "https://[2606:4700::1111]/a.mp3",
  ])("allows %s", (url) => {
    expect(isSafePublicAudioUrl(url)).toBe(true);
  });

  it.each([
    "file:///audio.mp3",
    "ftp://cdn.example.com/a.mp3",
    "http://127.0.0.1",
    "http://0.0.0.0",
    "http://100.100.100.200/latest/meta-data/",
    "http://169.254.169.254/latest/meta-data",
    "http://192.0.0.1/",
    "http://198.19.0.1/",
    "http://224.0.0.1/",
    "http://240.0.0.1/",
    "http://[::]",
    "http://[::1]",
    "http://[::7f00:1]/",
    "http://[::ffff:127.0.0.1]",
    "http://[::ffff:8.8.8.8]",
    "http://[64:ff9b::a9fe:a9fe]/",
    "http://[2002:7f00:1::]/",
    "http://[fe80::1]",
    "http://[fd00::1]",
    "http://[ff02::1]/",
    "http://10.0.0.1",
    "http://192.168.1.1",
    "http://172.16.0.1",
    "http://user:pass@example.com",
    "http://localhost:3000",
    "http://LOCALHOST.",
    "http://localhost../",
    "http://audio.local",
    "http://audio.internal...",
    "not a URL",
  ])("blocks %s", (url) => {
    expect(isSafePublicAudioUrl(url)).toBe(false);
  });

  it.each([
    [],
    [{ address: "169.254.169.254", family: 4 }],
    [{ address: "8.8.8.8", family: 4 }, { address: "169.254.169.254", family: 4 }],
    [{ address: "8.8.8.8", family: 4 }, { address: "0:0:0:0:0:ffff:7f00:1", family: 6 }],
  ].map((addresses) => ({ addresses })))("rejects unsafe or empty DNS answers: $addresses", async ({ addresses }) => {
    const lookup = vi.fn().mockResolvedValue(addresses);
    await expect(resolveSafePublicAudioAddress("http://169.254.169.254.nip.io/", lookup)).rejects.toThrow("public addresses");
    expect(lookup).toHaveBeenCalledWith("169.254.169.254.nip.io", { all: true, verbatim: true });
  });

  it("validates literal URLs without looking them up", async () => {
    const lookup = vi.fn();
    await expect(resolveSafePublicAudioAddress("http://localhost../", lookup)).rejects.toThrow("public host");
    await expect(resolveSafePublicAudioAddress("https://[2606:4700::1111]/", lookup))
      .resolves.toEqual({ address: "2606:4700::1111", family: 6 });
    expect(lookup).not.toHaveBeenCalled();
  });

  it("blocks unsafe DNS results before connecting and pins the validated address without following redirects", async () => {
    ENV.forgeApiUrl = "https://forge.example";
    ENV.forgeApiKey = "test-key";
    const resolver: { lookup: NonNullable<Parameters<typeof resolveSafePublicAudioAddress>[1]> } = dns;
    const lookup = vi.spyOn(resolver, "lookup");
    const destroy = vi.fn();
    const download = vi.spyOn(http, "get").mockImplementation((_url, options, onResponse) => {
      const resolved = vi.fn();
      options.lookup?.("cdn.example.com", {}, resolved);
      expect(resolved).toHaveBeenCalledWith(null, "8.8.8.8", 4);
      onResponse?.({
        statusCode: 302,
        headers: { location: "https://other.example.com/a.mp3" },
        destroy,
      } as unknown as IncomingMessage);
      return new EventEmitter() as ClientRequest;
    });

    await expect(transcribeAudio({ audioUrl: "http://localhost" })).resolves.toMatchObject({ code: "INVALID_FORMAT" });
    lookup.mockResolvedValueOnce([{ address: "169.254.169.254", family: 4 }]);
    await expect(transcribeAudio({ audioUrl: "http://169.254.169.254.nip.io/" })).resolves.toMatchObject({ code: "SERVICE_ERROR" });
    expect(download).not.toHaveBeenCalled();
    lookup.mockResolvedValueOnce([{ address: "8.8.8.8", family: 4 }]);
    const audioUrl = "http://cdn.example.com/a.mp3";
    await expect(transcribeAudio({ audioUrl })).resolves.toMatchObject({
      code: "SERVICE_ERROR",
      details: "Audio URL redirects are not allowed",
    });
    expect(lookup).toHaveBeenCalledTimes(2);
    expect(download).toHaveBeenCalledTimes(1);
    expect(download).toHaveBeenCalledWith(new URL(audioUrl), expect.objectContaining({ agent: false }), expect.any(Function));
    expect(destroy).toHaveBeenCalledOnce();
  });

  it("uploads audio from a successful public download", async () => {
    ENV.forgeApiUrl = "https://forge.example";
    ENV.forgeApiKey = "test-key";
    const data = Buffer.from("audio");
    vi.spyOn(http, "get").mockImplementation((_url, _options, onResponse) => {
      const response = Object.assign(Readable.from([data]), {
        statusCode: 200,
        headers: { "content-type": "audio/wav" },
      });
      onResponse?.(response as IncomingMessage);
      return new EventEmitter() as ClientRequest;
    });
    const result = { language: "en", duration: 1, text: "hello", segments: [] };
    const upload = vi.fn(async (_url: string, options: RequestInit) => {
      const file = (options.body as FormData).get("file") as Blob;
      expect(file.type).toBe("audio/wav");
      expect(Buffer.from(await file.arrayBuffer())).toEqual(data);
      return Response.json(result);
    });
    vi.stubGlobal("fetch", upload);

    await expect(transcribeAudio({ audioUrl: "http://8.8.8.8/audio.wav" })).resolves.toEqual(result);
    expect(upload).toHaveBeenCalledOnce();
  });
});

describe("caption retry messages", () => {
  const renderWav = async () => encodePcm16Wav([Float32Array.of(0.5, -0.5)], 16_000);
  const defaultMessage = "リクエストが多すぎます。しばらくしてから再試行してください。";
  const retryMessage = "リクエストが多すぎます。しばらくしてから再試行してください（約 12 秒後）。";

  it.each([[12, retryMessage], [undefined, defaultMessage]])(
    "localizes the rate-limit result with retryAfterSec %s",
    async (retryAfterSec, message) => {
      const callTranscribe = async (): Promise<CaptionTranscriptionResponse> => ({
        ok: false, code: "RATE_LIMITED", error: "Too many transcription requests", retryAfterSec,
      });
      await expect(transcribeProjectToCaptions({ project: project(), renderWav, callTranscribe }))
        .rejects.toMatchObject({ code: "RATE_LIMITED", message });
    },
  );

  it.each([["12", retryMessage], [null, defaultMessage]])(
    "localizes an HTTP 429 with Retry-After %s",
    async (retryAfter, message) => {
      const callTranscribe = async () => {
        const headers = retryAfter ? { "Retry-After": retryAfter } : undefined;
        const response = new Response(null, { status: 429, headers });
        throw new TRPCClientError("Too Many Requests", { meta: { response } });
      };
      await expect(transcribeProjectToCaptions({ project: project(), renderWav, callTranscribe }))
        .rejects.toMatchObject({ code: "RATE_LIMITED", message });
    },
  );
});
