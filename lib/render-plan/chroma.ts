import { parseHexRgb, sanitizeChromaKey } from "../chroma-key";
import type { VideoSegment } from "./types";

export const CHROMA_FEATURE = "fx.chroma" as const;

export type SegmentChroma = NonNullable<VideoSegment["chroma"]>;

// -0 becomes +0 so the wire never carries a signed zero.
const plus = (value: number): number => value + 0;

/** Wire form of a clip's chroma key, or undefined when `sanitizeChromaKey` rejects it. Always a fresh object. */
export function normalizeChroma(raw: unknown): SegmentChroma | undefined {
  if (raw === null || typeof raw !== "object") return undefined;
  const clean = sanitizeChromaKey(raw as Parameters<typeof sanitizeChromaKey>[0]);
  if (!clean) return undefined;
  const [r, g, b] = parseHexRgb(clean.keyColor);
  return {
    color: [r, g, b],
    similarity: plus(clean.similarity),
    smoothness: plus(clean.smoothness),
    spill: plus(clean.spillSuppression),
  };
}
