export interface ReverseRequest {
  uri: string;
  inUs: number;
  outUs: number;
}

export type ReverseResolver = (request: ReverseRequest) => string | undefined;

export const REVERSE_FEATURE = "time.reverse";
export const REVERSE_MAX_WINDOW_US = 60_000_000;
export const REVERSE_MAX_SOURCE_US = 86_400_000_000;

export function reverseLimitExceeded({ inUs, outUs }: ReverseRequest): boolean {
  return outUs - inUs > REVERSE_MAX_WINDOW_US || outUs > REVERSE_MAX_SOURCE_US;
}

export function omitReverse(omit?: readonly string[] | "v2"): readonly string[] | "v2" {
  if (omit === "v2") return omit;
  let hasReverse = false;
  const names = (omit ?? []).filter((name) => {
    if (name !== REVERSE_FEATURE) return true;
    if (hasReverse) return false;
    hasReverse = true;
    return true;
  });
  if (!hasReverse) names.push(REVERSE_FEATURE);
  return names;
}

export function reverseRequestKey({ uri, inUs, outUs }: ReverseRequest): string {
  return JSON.stringify([uri, inUs, outUs]);
}
