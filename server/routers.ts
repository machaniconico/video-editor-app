import { z } from "zod";
import { CAPTION_AUDIO_MIME_TYPES, type CaptionTranscriptionResponse } from "../shared/caption-transcription";
import { transcribeAudioBase64 } from "./_core/voiceTranscription";
import { COOKIE_NAME } from "../shared/const.js";
import { getSessionCookieOptions } from "./_core/cookies";
import { createIpRateLimiter, extractClientIp } from "./_core/rateLimit";
import { systemRouter } from "./_core/systemRouter";
import { publicProcedure, router } from "./_core/trpc";

const limitCaptionRequests = createIpRateLimiter({ maxRequests: 10, windowMs: 10 * 60 * 1000 });

export const appRouter = router({
  // if you need to use socket.io, read and register route in server/_core/index.ts, all api should start with '/api/' so that the gateway can route correctly
  system: systemRouter,
  auth: router({
    me: publicProcedure.query((opts) => opts.ctx.user),
    logout: publicProcedure.mutation(({ ctx }) => {
      const cookieOptions = getSessionCookieOptions(ctx.req);
      ctx.res.clearCookie(COOKIE_NAME, { ...cookieOptions, maxAge: -1 });
      return {
        success: true,
      } as const;
    }),
  }),

  captions: router({
    transcribe: publicProcedure
      .input(z.object({
        audioBase64: z.string().min(1).max(24_000_000),
        mimeType: z.enum(CAPTION_AUDIO_MIME_TYPES).default("audio/wav"),
        language: z.string().max(16).optional(),
        prompt: z.string().max(500).optional(),
      }).strict())
      .mutation(({ ctx, input }): Promise<CaptionTranscriptionResponse> | CaptionTranscriptionResponse => {
        const limit = limitCaptionRequests(extractClientIp(ctx.req));
        if (!limit.allowed) {
          return {
            ok: false,
            code: "RATE_LIMITED",
            error: "Too many transcription requests",
            retryAfterSec: limit.retryAfterSec,
          };
        }
        return transcribeAudioBase64(input);
      }),
  }),
});

export type AppRouter = typeof appRouter;
